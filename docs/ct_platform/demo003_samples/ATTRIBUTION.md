# Demo 003 sample photos: attribution

Three "phone photo of a printed X-ray film" samples for the Demo 003 walk-through (ANN-33,
`docs/ct_platform/DEMO_003_RUNBOOK.md`). Each is **derived** from one public, openly licensed radiograph in the
test-data registry (`docs/ct_platform/test_data_registry.json`). No patient data from this project is in them.

**Derived:** perspective/glare added. Precisely: white paper-like border, placed on a desk-coloured background with a
perspective tilt, a glare blob, slight blur and sensor noise, then scaled to 1800 x 2400 px and saved as JPEG
(quality 85, EXIF Make/Model/Orientation=1 only, no GPS). Made with `web/ct-viewer/tests/demo003_photos.py`
(the "phone" effects). They are not the originals and must not be used to judge the source images.

| File | Source | Licence | Source URL | Attribution |
|---|---|---|---|---|
| `knee_film_photo.jpg` | FracAtlas `IMG0000068.jpg` (knee, non-fractured set); registry case `xr-knee-fracatlas-img0000068` | CC BY 4.0 (<https://creativecommons.org/licenses/by/4.0/>) | <https://ndownloader.figshare.com/files/65518038> (member `FracAtlas/images/Non_fractured/IMG0000068.jpg`); record <https://figshare.com/articles/dataset/The_dataset/22363012>, DOI 10.6084/m9.figshare.22363012 | Abedeen I. et al. FracAtlas: A Dataset for Fracture Classification, Localization and Segmentation of Musculoskeletal Radiographs. Scientific Data 10, 521 (2023). Data: figshare DOI 10.6084/m9.figshare.22363012 (CC BY 4.0). Modified: perspective/glare added. |
| `hand_film_photo.jpg` | FracAtlas `IMG0000035.jpg` (hand, non-fractured set); registry case `xr-hand-fracatlas-img0000035` | CC BY 4.0 (<https://creativecommons.org/licenses/by/4.0/>) | <https://ndownloader.figshare.com/files/65518038> (member `FracAtlas/images/Non_fractured/IMG0000035.jpg`); record <https://figshare.com/articles/dataset/The_dataset/22363012>, DOI 10.6084/m9.figshare.22363012 | Abedeen I. et al. (as above), CC BY 4.0. Modified: perspective/glare added. |
| `chest_film_photo.jpg` | Wikimedia Commons "Normal posteroanterior (PA) chest radiograph (X-ray).jpg"; registry case `xr-chest-commons-normal-pa` | CC0 1.0 (<https://creativecommons.org/publicdomain/zero/1.0/>) | <https://commons.wikimedia.org/wiki/File:Normal_posteroanterior_(PA)_chest_radiograph_(X-ray).jpg> | Mikael Häggström, "Normal posteroanterior (PA) chest radiograph (X-ray)", Wikimedia Commons, CC0 1.0. Modified: perspective/glare added. |

The hand sample shows the source image's own "R Hand" marker and a clinic logo burned into the original radiograph;
they are part of the CC BY 4.0 source, not personal data. They make a good target for the "cover printed details"
step in the demo.

Answers used in the walk-through: knee - Body area Knee, View AP, Side Left; hand - Hand, PA, Right (the film's own
"R" marker); chest - Chest, PA (no side is asked). The app never reads the side from a photo: the highlight follows
what the user chooses.
