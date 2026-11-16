# Spec: Telegram Bot Audio Language Selection and PT-BR Release Scoring

## Problem Statement

When users request movies, series, or anime via the Telegram Bot, clicking **Selecionar** on the TMDB poster carousel immediately auto-snatches the highest-scoring Prowlarr candidate without asking for or surfacing the release's audio language (`PT-BR / Dual / Dublado` vs `Original`).

Even when opening **Escolher Outro Release**, buttons display only resolution, file size, seeder count, and indexer name — hiding whether a torrent contains Portuguese audio, Dual Audio, or Original audio only. As a result, users cannot tell before or after snatching whether they downloaded a dubbed/dual-audio copy or an English-only copy.

On the backend, release search and scoring suffer from two structural gaps:
1. Release parsing does not classify audio tracks (`dual`, `dublado`, `multi`, `original`) or accept a caller's preferred audio language during scoring.
2. TMDB metadata search returns only the default English title (e.g., `"Cinderella"`), without localized Portuguese (`pt-BR`) aliases (e.g., `"Cinderela"`). Releases uploaded to private Brazilian trackers such as `BJ-Share` under localized Portuguese titles fail title-relevance matching and incur a `-1000` score penalty, dropping healthy PT-BR releases below English-only torrents.

## Solution

Deliver end-to-end **1-Tap Audio Language Selection (Option A)** across the Telegram Bot and MDM API:

1. **1-Tap Language Selection on the Carousel**:
   - When the user did not specify an audio language in their chat request, the TMDB carousel presents two 1-tap action buttons: **🇧🇷 PT-BR / Dual** and **🇺🇸 Original**, alongside navigation and cancel controls.
   - When the user already specified a language in their prompt (e.g., *"baixe Cinderela em ptbr"* or *"legendado"*), the carousel displays a single confirmation button highlighted with the detected language (`✅ Baixar (🇧🇷 PT-BR)` or `✅ Baixar (🇺🇸 Original)`).
2. **Natural Language & Slash Command Intent Extraction**:
   - Both AI-assisted parsing and heuristic/slash-command fallback extract `preferredLanguage` (`'pt-br' | 'original' | null`) from phrases such as `ptbr`, `pt-br`, `dublado`, `dub`, `dual`, `em português`, `nacional` vs `legendado`, `leg`, `original`, `áudio original`, `em inglês`, while stripping those modifiers from the media title before querying TMDB.
3. **Audio Language Classification, Localized PT-BR Aliases & Scoring**:
   - Classify `audioLanguage` (`'dual' | 'dublado' | 'multi' | 'original'`) and `hasPtBrAudio` on every parsed torrent release candidate.
   - Enrich TMDB metadata results with `ptBrTitle` (`language=pt-BR` lookup) and forward it as an alias (and secondary Prowlarr search query when `preferredLanguage === 'pt-br'`) so Portuguese-titled torrents match title relevance cleanly.
   - Apply language-aware weighting inside release scoring for `'pt-br'`, `'original'`, and `'any'`.
4. **Audio Badges & Fallback Transparency in Telegram**:
   - Render clear audio badges (`🇧🇷 Dual`, `🇧🇷 Dublado`, `🌐 Multi`, `🇺🇸 Original`) on the Snatch Confirmation Card and on every release button in **Escolher Outro Release**.
   - Display a non-blocking warning on the confirmation card if the user requested `PT-BR / Dual` audio and no Portuguese/Dual release was available, requiring fallback to an `Original` release.

## User Stories

1. As a Telegram User, I want to tap **🇧🇷 PT-BR / Dual** or **🇺🇸 Original** directly on the search carousel, so that I can pick my preferred audio track in a single tap with zero extra menus.
2. As a Telegram User, I want to write natural messages like *"baixe Cinderela em ptbr"* or *"quero Oppenheimer legendado"*, so that the bot automatically understands my audio preference without extra clicks.
3. As a Telegram User writing a request with language keywords, I want those keywords stripped from the TMDB search query, so that adding `"em ptbr"` or `"dublado"` does not break metadata search accuracy.
4. As a Telegram User who included a language keyword in my prompt, I want the carousel confirmation button to reflect my detected choice (`✅ Baixar (🇧🇷 PT-BR)` or `✅ Baixar (🇺🇸 Original)`), so that I can verify my preference before snatching.
5. As a Telegram User browsing the carousel with slash commands (`/filme`, `/serie`, `/anime`, `/baixar`), I want language extraction and 1-tap carousel buttons to work consistently across all commands.
6. As a Telegram User requesting a TV show or Anime, I want my selected audio language (`pt-br` or `original`) preserved through the Episodic Selection Menu (Season Pack / Episode / Watch Next), so that the chosen audio track applies to the actual torrent snatch.
7. As a Telegram User selecting **🇧🇷 PT-BR / Dual**, I want `DUAL` audio releases preferred alongside `DUBLADO` / `PT-BR` releases over single-language English releases, so that I get Brazilian Portuguese audio whenever available.
8. As a Telegram User selecting **🇧🇷 PT-BR / Dual**, I want `DUAL` releases ranked slightly ahead of audio-only `DUBLADO` releases (at equivalent quality), so that viewers in my household can still switch between Portuguese and original audio in Jellyfin.
9. As a Telegram User selecting **🇺🇸 Original**, I want `Original` and `DUAL` releases prioritized while `DUBLADO`-only releases are penalized, so that I never accidentally end up with a Portuguese-only dub when requesting original audio.
10. As a Telegram User on a Brazilian private tracker (`BJ-Share`), I want releases titled in Portuguese (e.g., *"Cinderela 1950 1080p WEBrip Dual"*) to be queried and recognized as valid title matches against English TMDB titles, so that healthy PT-BR releases are never penalized as unrelated titles.
11. As a Telegram User, I want clear audio badges (`🇧🇷 Dual`, `🇧🇷 Dublado`, `🌐 Multi`, `🇺🇸 Original`) displayed on the "Download Iniciado!" confirmation card, so that I immediately know which audio tracks are included in the snatched torrent.
12. As a Telegram User opening **Escolher Outro Release**, I want every alternative release button prefixed with its audio badge alongside resolution, size, seeders, and tracker name, so that I can intentionally switch between Dual, Dublado, or Original torrents.
13. As a Telegram User whose **🇧🇷 PT-BR / Dual** request yields only English/Original releases, I want the bot to fall back to the healthiest available release while showing an explicit warning on the confirmation card, so that I know PT-BR audio was not found without silent failure.
14. As an Admin or API Consumer, I want release candidates returned by `/requests/search-releases` to include normalized `audioLanguage` metadata even when no language preference filter is supplied, so that the Web UI or future clients can also display audio badges cleanly.
15. As a Developer maintaining the codebase, I want existing files approaching the 400-line monolith limit (`prowlarr`, `metadata`, `search` routes, `apiClient`, `snatchHandler`) to be cleanly decomposed into cohesive modules (`<= 400` lines), so that the feature respects repository architecture boundaries.

## Implementation Decisions

- **Audio Classification Model**:
  - Extend release parsing to derive `audioLanguage` with values `'dual' | 'dublado' | 'multi' | 'original'`:
    - `'dual'`: explicit dual-audio markers (`dual`, `dual audio`, `dual-audio`).
    - `'dublado'`: Portuguese-only dub/release markers (`dublado`, `dub`, `pt-br`, `ptbr`, `portugues`, `nacional`).
    - `'multi'`: multi-audio markers (`multi`, `multi-audio`) when not purely subtitle-only tags (`multisubs` / `multi-subs` do not imply dubbed audio).
    - `'original'`: default when no dubbed/dual audio indicator is present.
  - Shape carried across API and bot boundaries:
    - `AudioLanguage = 'dual' | 'dublado' | 'multi' | 'original'`
    - `PreferredLanguage = 'pt-br' | 'original' | 'any'`
- **TMDB Portuguese Alias Enrichment**:
  - Extend `MetadataCandidate` with `ptBrTitle?: string | null` and `preferredLanguage?: PreferredLanguage | null` support during release searches.
  - Enrich TMDB results (via `language=pt-BR` lookup or localized metadata resolution) with minimal latency and non-blocking fallback so failure to resolve `ptBrTitle` never fails search.
  - Include `ptBrTitle` in scoring `aliases` and, for movie searches where `preferredLanguage === 'pt-br'` and `ptBrTitle` differs from the primary title, run a secondary Prowlarr query using `ptBrTitle` (plus year fallback) so Portuguese-titled uploads are discovered and scored fairly.
- **Language-Aware Scoring Matrix**:
  - Keep existing `preferredLanguage === 'any'` (or omitted) behavior intact aside from the small existing boost for dual/multi-sub releases.
  - When `preferredLanguage === 'pt-br'`:
    - Boost `'dual'` (`+220`) and `'dublado'` (`+200`) — keeping `dual` slightly favored over single-track `dublado` when resolution and health match — and boost `'multi'` (`+80`).
    - Penalize `'original'`-only releases (`-200`) so healthy PT-BR releases rank first while still allowing controlled fallback rather than returning empty when PT-BR does not exist.
  - When `preferredLanguage === 'original'`:
    - Prioritize `'original'` (`+100`) and `'dual'` (`+80`), keep `'multi'` positive (`+40`), and penalize `'dublado'`-only releases (`-250`).
- **API Contracts (`apps/api`)**:
  - Update `/requests/search-releases` request schema to accept optional `ptBrTitle` and `preferredLanguage` (`'pt-br' | 'original' | 'any'`).
  - Include `audioLanguage` on each returned release candidate and a boolean flag or signal (`requestedLanguageMatched` or derivable from `recommended` + `preferredLanguage`) indicating whether the selected candidate satisfies the requested language.
- **Telegram Bot Flows & Callback Encoding (`apps/telegram-bot`)**:
  - Keep all `callback_data` payloads strictly within Telegram's 64-byte limit using short token actions:
    - Carousel split buttons (no pre-detected language): `c:<token>:pick_ptbr` (**🇧🇷 PT-BR / Dual**) and `c:<token>:pick_orig` (**🇺🇸 Original**).
    - Carousel pre-detected button (language extracted from prompt): `c:<token>:pick` carrying `session.intent.preferredLanguage`.
  - Pass `preferredLanguage` through `CarouselHandler` -> `EpisodicHandler` (preserving it in `EpisodicSession`) -> `SnatchHandler` (`SnatchParams` & `SnatchSession`).
  - Update confirmation and release picker formatting so every release button shows `[badge] • [resolution] • [size] • S:[seeders] ([indexer])`.
- **Modularity & Line Limits (`no-monoliths`)**:
  - Extract cohesive helper modules where source files exceed or approach 400 lines (such as metadata TMDB/AniList providers, Prowlarr search orchestration helpers, search route handlers, bot API client sub-helpers, and snatch/waitlist callbacks) so all touched production files stay strictly `<= 400` lines and test files stay `<= 500` lines.

## Testing Decisions

- **Good Tests Principle**: Verify external behavior through public module boundaries, Fastify route contracts, and mocked Telegram/API seams rather than testing internal regexes or private helper methods in isolation.
- **Core Testing Seams**:
  1. **Scoring & Query Seam (`scoreRelease` & `ProwlarrService.searchReleases`)**: Verify PT-BR title alias matching eliminates `-1000` relevance penalties for Portuguese-named torrents, verify `'pt-br'` vs `'original'` vs `'any'` ranking behavior (including `dual` > `dublado` > `original` for PT-BR requests and `original` / `dual` > `dublado` for Original requests), and verify Prowlarr secondary querying with `ptBrTitle` and `infoHash` deduplication.
  2. **API Route Seam (`POST /requests/search-releases` & `/requests/search-metadata`)**: Verify schema validation, `ptBrTitle` propagation, and `audioLanguage` output via Fastify test injection.
  3. **Bot Intent Parser Seam (`IntentParser.parseIntent`)**: Verify natural language phrases (`ptbr`, `dublado`, `dual`, `legendado`, `áudio original`) and slash commands extract `preferredLanguage` accurately while cleaning titles cleanly, across both LLM-mocked and heuristic fallback paths.
  4. **Telegram Interaction Seam (`CarouselHandler`, `EpisodicHandler`, `MessageHandler`, `SnatchHandler`)**: Verify Option A split keyboard buttons vs pre-detected single confirm button, `callback_data <= 64` bytes, language preservation across carousel -> episodic -> snatch flows, audio badges in confirmation cards and release picker buttons, and PT-BR unavailability fallback warnings.
- **Prior Art**:
  - Follow API release scoring and multi-query test patterns in `release_search_relevance.test.ts`, `prowlarr_dual_query.test.ts`, and `metadata.test.ts`.
  - Follow Telegram bot unit/flow mock patterns in `carouselHandler.test.ts`, `episodicAndSnatch.test.ts`, `intentParser.test.ts`, `messageHandler.test.ts`, and `apiClient.test.ts`.

## Out of Scope

- Per-user persisted default language preferences in the database (e.g., `/idioma` command or web settings toggle) — planned as a follow-up enhancement after 1-tap selection ships.
- Interactive audio-language prompts on the MDM Web UI request wizard (handled separately in frontend views).
- Deep `ffprobe` inspection of torrent contents prior to download (classification relies on release title conventions from indexers/trackers).
- Automatic OpenSubtitles or Whisper/Subgen subtitle triggering rules based on the chosen audio language.

## Further Notes

- Language detection intentionally distinguishes `multisubs` / `multi-subs` (subtitle packs) from `multi` / `dual` / `dublado` (audio tracks) so English-audio releases with multi-language subtitles are not misclassified as PT-BR dubbed audio.
- Splitting implementation into backend search/scoring (`Ticket 1`), bot intent/client propagation (`Ticket 2`), and 1-tap UI/badge UX (`Ticket 3`) allows each slice to land green with full test coverage.
