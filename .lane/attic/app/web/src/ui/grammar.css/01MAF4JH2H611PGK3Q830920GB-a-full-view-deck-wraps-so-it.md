---
id: 01MAF4JH2H611PGK3Q830920GB
anchor: .ap .ab-full .pn-deck
created: 2026-12-22T15:05:31Z
norm: '1'
---

A full-view deck wraps, so it must not inherit panes.css's right-edge mask-image: the mask clips the cards' 0.5px shadow hairline on top, left and bottom and fades the last column. alignment.spec.ts guards it.
