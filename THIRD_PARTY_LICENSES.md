# Third-Party Licenses & Attributions

## Lensfun Optical Lens Calibration Database

- **Component:** Worldwide optical lens calibration dataset (`shared/lensfun_db.json`)
- **Upstream Project:** Lensfun (<https://lensfun.github.io/> / <https://github.com/lensfun/lensfun>)
- **License:** Creative Commons Attribution-ShareAlike 3.0 Unported (CC BY-SA 3.0)
- **License URL:** <https://creativecommons.org/licenses/by-sa/3.0/>
- **Copyright:** © Lensfun contributors

### Summary of Modifications

DarkKnight converts the upstream Lensfun XML calibration files (`data/db/*.xml`) into a
compact JSON representation (`shared/lensfun_db.json`) via the reproducible build script
`scripts/sync-lensfun-db.mjs`:

1. Distortion models (`ptlens`, `poly3`, `poly5`) are fitted via weighted least-squares
   to DarkKnight's aspect-normalized Brown-Conrady `k1 * r^2 + k2 * r^4` slider model.
2. Vignetting models (`pa`) select the widest calibrated aperture at the furthest focus
   distance per focal length and map corner transmission to DarkKnight's optical vignette
   restoration slider.
3. Transverse chromatic aberration models (`poly3`, `linear`) evaluate radial R/B edge
   shifts at `0.85 * R_max` to compute DarkKnight's chromatic aberration slider.
4. Multi-focal zoom calibrations are merged across channels and capped to at most 12
   representative focal lengths per lens.

In accordance with CC BY-SA 3.0, the derived optical database file `shared/lensfun_db.json`
is distributed under the same CC BY-SA 3.0 license.
