# Dependencies & attribution

Per Helm tenet 2 (reference and attribute), everything Joiner builds on is
credited here and surfaced in the in-app Credits screen.

## Runtime

| Component | Licence | Notes |
|-----------|---------|-------|
| [PySide6 / Qt for Python](https://www.qt.io/qt-for-python) | LGPL-3.0 | GUI toolkit. Dynamically linked; not statically bundled. |
| [ezdxf](https://ezdxf.mozman.at/) | MIT | Reads and writes DXF. Joiner maps its geometry onto ezdxf rather than implementing the format — Helm tenet 1. |

## Fonts (bundled — SIL Open Font License 1.1)

The three Binnacle type faces ship with the product; their OFL notices ship with
them under `src/joiner/ui/theme/fonts/` (see that folder's README).

| Face | Role | Licence |
|------|------|---------|
| Space Grotesk | Display — names, headers, hero numbers | SIL OFL 1.1 |
| Inter | UI / body | SIL OFL 1.1 |
| IBM Plex Mono | Data — dimensions, paths, code, labels | SIL OFL 1.1 |

## Design system

- **Binnacle** — the house design language (behaviour, visual language, voice) and
  its token ports (`binnacle-tokens.css`, `binnacle.qss`, glyph set). Referenced,
  not restated. See `docs/binnacle/`.

## Cut/nest algorithms

Joiner's cut-list and nesting algorithms are written in-house, so no
licence-incompatible code is pulled into an AGPL-3.0 project. See `PRINCIPLES.md`.
